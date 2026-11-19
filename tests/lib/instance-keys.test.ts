import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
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
  tmpDir: `${(process.env.TMPDIR || "/tmp").replace(/\/$/, "")}/ixora-instance-keys-${process.pid}`,
}));

vi.mock("../../src/lib/constants.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/lib/constants.js")
  >("../../src/lib/constants.js");
  return { ...actual, IXORA_DIR: tmpDir, ENV_FILE: join(tmpDir, ".env") };
});

// An in-memory OS keyring: `keyringUsable` false is a machine without one.
const { keyring, state } = vi.hoisted(() => ({
  keyring: new Map<string, string>(),
  state: { keyringUsable: false },
}));
vi.mock("../../src/lib/secrets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/secrets.js")>();
  return {
    ...actual,
    sealIfAvailable: (account: string, value: string) => {
      if (!state.keyringUsable) return value;
      keyring.set(account, value);
      return `ref+keyring://${account}`;
    },
    resolveRef: (ref: string) => {
      const value = keyring.get(actual.parseRef(ref).path);
      if (value === undefined) throw new Error("not found");
      return value;
    },
    keyringDelete: (account: string) => {
      keyring.delete(account);
    },
  };
});

import {
  adminTokenKey,
  sha256Hex,
  removeInstanceKey,
  storeInstanceKey,
} from "../../src/lib/instance-keys.js";

const { IXORA_DIR_DISPLAY } = await import("../../src/lib/constants.js");

describe("instance keys", () => {
  beforeEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("sha256Hex hashes the whole token", () => {
    expect(
      sha256Hex("ixp_003aUlTJC7tjlCTQj2uNU3MFagCXG9LRKRcwGkBIDlf1Yo7hP"),
    ).toBe("aff129a8036ec62753f71d4e50bf11bcedfca19b4618d14adae8e67836ebe36c");
  });

  it("adminTokenKey is the resolver's SYSTEM_<ID>_AGENTOS_KEY", () => {
    expect(adminTokenKey("my-prod")).toBe("SYSTEM_MY_PROD_AGENTOS_KEY");
  });

  describe("storeInstanceKey / removeInstanceKey", () => {
    const tempEnv = (): string => {
      const envFile = join(mkdtempSync(join(tmpdir(), "ixora-sk-store-")), ".env");
      writeFileSync(envFile, "IXORA_VERSION='latest'\n");
      return envFile;
    };

    beforeEach(() => {
      keyring.clear();
      state.keyringUsable = true;
    });

    it("stores the credential in the OS keyring; .env holds only the reference", () => {
      const envFile = tempEnv();

      expect(storeInstanceKey("prod", "ixp_secret", envFile)).toBe(true);

      const env = readFileSync(envFile, "utf-8");
      expect(env).toContain("SYSTEM_PROD_AGENTOS_KEY='ref+keyring://SYSTEM_PROD_AGENTOS_KEY'");
      expect(env).not.toContain("ixp_secret");
      expect(keyring.get("SYSTEM_PROD_AGENTOS_KEY")).toBe("ixp_secret");
    });

    it("falls back to plaintext in .env without a usable keyring", () => {
      state.keyringUsable = false;
      const envFile = tempEnv();

      expect(storeInstanceKey("prod", "ixp_secret", envFile)).toBe(false);

      expect(readFileSync(envFile, "utf-8")).toContain("SYSTEM_PROD_AGENTOS_KEY='ixp_secret'");
    });

    it("removal deletes the keyring entry with the .env line", () => {
      const envFile = tempEnv();
      storeInstanceKey("prod", "ixp_secret", envFile);

      removeInstanceKey("prod", envFile);

      expect(readFileSync(envFile, "utf-8")).not.toContain("SYSTEM_PROD_AGENTOS_KEY");
      expect(keyring.has("SYSTEM_PROD_AGENTOS_KEY")).toBe(false);
    });
  });

});

function parseInt62(value: string): number {
  const alphabet =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  return [...value].reduce((n, c) => n * 62 + alphabet.indexOf(c), 0);
}
