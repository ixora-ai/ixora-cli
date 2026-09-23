import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { crc32 } from "node:zlib";

const { tmpDir } = vi.hoisted(() => ({
  tmpDir: `${(process.env.TMPDIR || "/tmp").replace(/\/$/, "")}/ixora-stack-keys-${process.pid}`,
}));

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return { ...actual, IXORA_DIR: tmpDir, ENV_FILE: join(tmpDir, ".env") };
});

import {
  adminTokenKey,
  ensureAdminToken,
  ensureVaultKeyFile,
  generateAdminToken,
  sha256Hex,
  vaultKeyFile,
} from "../../src/lib/stack-keys.js";

const BASE62 = /^[0-9A-Za-z]+$/;

describe("stack keys", () => {
  beforeEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("generateAdminToken", () => {
    it("matches the shared test vector (the API validates the same rule)", () => {
      const random = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
      expect(generateAdminToken(random)).toBe(
        "ixp_003aUlTJC7tjlCTQj2uNU3MFagCXG9LRKRcwGkBIDlf1Yo7hP",
      );
      expect(generateAdminToken(Buffer.alloc(32))).toBe(
        "ixp_00000000000000000000000000000000000000000002CZclj",
      );
    });

    it("is ixp_ + 43 base62 chars + a 6-char base62 CRC32 of them", () => {
      const token = generateAdminToken();
      expect(token).toHaveLength(53);
      expect(token.startsWith("ixp_")).toBe(true);
      const body = token.slice(4, 47);
      const checksum = token.slice(47);
      expect(body).toMatch(BASE62);
      expect(checksum).toMatch(BASE62);
      expect(parseInt62(checksum)).toBe(crc32(body));
    });

    it("is random", () => {
      expect(generateAdminToken()).not.toBe(generateAdminToken());
    });
  });

  it("sha256Hex hashes the whole token", () => {
    expect(
      sha256Hex("ixp_003aUlTJC7tjlCTQj2uNU3MFagCXG9LRKRcwGkBIDlf1Yo7hP"),
    ).toBe("aff129a8036ec62753f71d4e50bf11bcedfca19b4618d14adae8e67836ebe36c");
  });

  it("adminTokenKey is the resolver's SYSTEM_<ID>_AGENTOS_KEY", () => {
    expect(adminTokenKey("my-prod")).toBe("SYSTEM_MY_PROD_AGENTOS_KEY");
  });

  describe("ensureAdminToken", () => {
    it("generates a token into .env once and never replaces it", () => {
      const envFile = join(mkdtempSync(join(tmpdir(), "ixora-sk-env-")), ".env");
      writeFileSync(envFile, "IXORA_VERSION='latest'\n");

      ensureAdminToken("default", envFile);
      const first = readFileSync(envFile, "utf-8");
      expect(first).toMatch(/^SYSTEM_DEFAULT_AGENTOS_KEY='ixp_[0-9A-Za-z]{49}'$/m);

      ensureAdminToken("default", envFile);
      expect(readFileSync(envFile, "utf-8")).toBe(first);
    });
  });

  describe("ensureVaultKeyFile", () => {
    it("writes one padded base64url 32-byte key, 0600 in a 0700 dir", () => {
      ensureVaultKeyFile("default");

      const file = vaultKeyFile("default");
      expect(file).toBe(join(tmpDir, "secrets", "default.vault.key"));
      const line = readFileSync(file, "utf-8");
      expect(line).toMatch(/^[A-Za-z0-9_-]{43}=\n$/);
      expect(Buffer.from(line.trim(), "base64url")).toHaveLength(32);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(tmpDir, "secrets")).mode & 0o777).toBe(0o700);
    });

    it("never overwrites an existing key", () => {
      ensureVaultKeyFile("default");
      const first = readFileSync(vaultKeyFile("default"), "utf-8");
      ensureVaultKeyFile("default");
      expect(readFileSync(vaultKeyFile("default"), "utf-8")).toBe(first);
    });

    it("gives each instance its own key", () => {
      ensureVaultKeyFile("default");
      ensureVaultKeyFile("prod");
      expect(existsSync(vaultKeyFile("prod"))).toBe(true);
      expect(readFileSync(vaultKeyFile("prod"), "utf-8")).not.toBe(
        readFileSync(vaultKeyFile("default"), "utf-8"),
      );
    });
  });
});

function parseInt62(value: string): number {
  const alphabet =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  return [...value].reduce((n, c) => n * 62 + alphabet.indexOf(c), 0);
}
