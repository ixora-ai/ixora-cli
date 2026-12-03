import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensurePrivateDir, writePrivateFile } from "../../src/lib/private-file.js";

describe("private files", () => {
  it("ensurePrivateDir creates the dir 0700 and tightens an existing 0755 one", () => {
    const root = mkdtempSync(join(tmpdir(), "ixora-private-"));
    const fresh = join(root, "a", "b");
    ensurePrivateDir(fresh);
    expect(statSync(fresh).mode & 0o777).toBe(0o700);

    const loose = join(root, "loose");
    mkdirSync(loose, { mode: 0o755 });
    chmodSync(loose, 0o755);
    ensurePrivateDir(loose);
    expect(statSync(loose).mode & 0o777).toBe(0o700);
  });

  it("writePrivateFile replaces a file with a 0600 one and leaves no temp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ixora-private-"));
    const file = join(dir, ".env");
    writeFileSync(file, "OLD=1\n", { mode: 0o644 });
    chmodSync(file, 0o644);

    writePrivateFile(file, "NEW=2\n");

    expect(readFileSync(file, "utf-8")).toBe("NEW=2\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual([".env"]);
  });
});
