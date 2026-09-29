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
  tmpDir: `${(process.env.TMPDIR || "/tmp").replace(/\/$/, "")}/ixora-stack-keys-${process.pid}`,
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
  ensureAdminToken,
  ensureVaultKeyFile,
  generateAdminToken,
  removeInstanceKey,
  sha256Hex,
  storeInstanceKey,
  vaultKeyFile,
  vaultKeyName,
} from "../../src/lib/stack-keys.js";

const { IXORA_DIR_DISPLAY } = await import("../../src/lib/constants.js");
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

  describe("ensureAdminToken", () => {
    const tempEnv = (content: string): string => {
      const envFile = join(mkdtempSync(join(tmpdir(), "ixora-sk-env-")), ".env");
      writeFileSync(envFile, content);
      return envFile;
    };
    const stored = (envFile: string): string | undefined =>
      /^SYSTEM_DEFAULT_AGENTOS_KEY='([^']*)'$/m.exec(readFileSync(envFile, "utf-8"))?.[1];

    it("stores a generated token in the OS keyring when one is usable", () => {
      keyring.clear();
      state.keyringUsable = true;
      const envFile = tempEnv("IXORA_VERSION='latest'\n");

      ensureAdminToken("default", envFile);
      const env = readFileSync(envFile, "utf-8");
      expect(stored(envFile)).toBe("ref+keyring://SYSTEM_DEFAULT_AGENTOS_KEY");
      expect(keyring.get("SYSTEM_DEFAULT_AGENTOS_KEY")).toMatch(/^ixp_[0-9A-Za-z]{49}$/);

      ensureAdminToken("default", envFile);
      expect(readFileSync(envFile, "utf-8")).toBe(env);
      state.keyringUsable = false;
    });

    it("announces a generated token stored in plaintext", () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const envFile = tempEnv("IXORA_VERSION='latest'\n");

      ensureAdminToken("default", envFile);

      expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain(
        `The admin sign-in key for default is stored in ${IXORA_DIR_DISPLAY}/.env (plaintext, mode 0600: no OS keyring is usable).`,
      );
      log.mockRestore();
    });

    it("generates a token into .env once and never replaces it", () => {
      const envFile = tempEnv("IXORA_VERSION='latest'\n");

      ensureAdminToken("default", envFile);
      const first = readFileSync(envFile, "utf-8");
      expect(first).toMatch(/^SYSTEM_DEFAULT_AGENTOS_KEY='ixp_[0-9A-Za-z]{49}'$/m);

      ensureAdminToken("default", envFile);
      expect(readFileSync(envFile, "utf-8")).toBe(first);
    });

    it("keeps any well-formed ixp_ token, e.g. one set by hand", () => {
      const token = generateAdminToken(Buffer.alloc(32));
      const envFile = tempEnv(`SYSTEM_DEFAULT_AGENTOS_KEY='${token}'\n`);

      ensureAdminToken("default", envFile);

      expect(stored(envFile)).toBe(token);
    });

    it.each([
      ["an older install's key", "sk-agentos-123"],
      ["a pre-ixp_ token", "ixr_003aUlTJC7tjlCTQj2uNU3MFagCXG9LRKRcwGkBIDlf1Yo7hP"],
      ["a bad checksum", "ixp_003aUlTJC7tjlCTQj2uNU3MFagCXG9LRKRcwGkBIDlf1Yo7hQ"],
    ])("replaces %s, which the API would reject", (_what, value) => {
      const envFile = tempEnv(`SYSTEM_DEFAULT_AGENTOS_KEY='${value}'\n`);

      ensureAdminToken("default", envFile);

      const token = stored(envFile);
      expect(token).not.toBe(value);
      expect(token).toMatch(/^ixp_[0-9A-Za-z]{49}$/);
      expect(parseInt62(token!.slice(47))).toBe(crc32(token!.slice(4, 47)));
    });

    it("under a shared database, a new instance takes a peer's key", () => {
      const token = generateAdminToken(Buffer.alloc(32));
      const envFile = tempEnv(
        `IXORA_DB_ISOLATION='shared'\nSYSTEM_DEFAULT_AGENTOS_KEY='${token}'\n`,
      );

      ensureAdminToken("prod", envFile, ["default", "prod"]);

      expect(readFileSync(envFile, "utf-8")).toContain(
        `SYSTEM_PROD_AGENTOS_KEY='${token}'`,
      );
    });

    it("under a shared database, the first instance's key is the one all share", () => {
      const envFile = tempEnv("IXORA_DB_ISOLATION='shared'\n");
      const ids = ["default", "dev", "prod"];

      for (const id of ids) ensureAdminToken(id, envFile, ids);

      const content = readFileSync(envFile, "utf-8");
      const keys = ids.map(
        (id) => new RegExp(`^${adminTokenKey(id)}='([^']*)'$`, "m").exec(content)?.[1],
      );
      expect(keys[0]).toMatch(/^ixp_[0-9A-Za-z]{49}$/);
      expect(new Set(keys).size).toBe(1);
    });

    it("per-system instances each get their own key", () => {
      const token = generateAdminToken(Buffer.alloc(32));
      const envFile = tempEnv(`SYSTEM_DEFAULT_AGENTOS_KEY='${token}'\n`);

      ensureAdminToken("prod", envFile, ["default", "prod"]);

      const prod = /^SYSTEM_PROD_AGENTOS_KEY='([^']*)'$/m.exec(
        readFileSync(envFile, "utf-8"),
      )?.[1];
      expect(prod).toMatch(/^ixp_[0-9A-Za-z]{49}$/);
      expect(prod).not.toBe(token);
    });
  });

  describe("vaultKeyName", () => {
    it("is the instance's own id, or shared when every instance shares one database", () => {
      const dir = mkdtempSync(join(tmpdir(), "ixora-sk-env-"));
      const perSystem = join(dir, "per-system.env");
      const shared = join(dir, "shared.env");
      writeFileSync(perSystem, "IXORA_VERSION='latest'\n");
      writeFileSync(shared, "IXORA_DB_ISOLATION='Shared'\n");

      expect(vaultKeyName("prod", perSystem)).toBe("prod");
      expect(vaultKeyName("prod", shared)).toBe("shared");
      expect(vaultKeyName("default", shared)).toBe("shared");
    });
  });

  describe("ensureVaultKeyFile", () => {
    it("writes one padded base64url 32-byte key, 0644 in a 0700 dir", () => {
      ensureVaultKeyFile("default");

      const file = vaultKeyFile("default");
      expect(file).toBe(join(tmpDir, "secrets", "default.vault.key"));
      const line = readFileSync(file, "utf-8");
      expect(line).toMatch(/^[A-Za-z0-9_-]{43}=\n$/);
      expect(Buffer.from(line.trim(), "base64url")).toHaveLength(32);
      // The api image's uid 61000 reads it through a bind mount, which keeps
      // the host mode; the 0700 directory keeps other host users out.
      expect(statSync(file).mode & 0o777).toBe(0o644);
      expect(statSync(join(tmpDir, "secrets")).mode & 0o777).toBe(0o700);
    });

    it("makes an existing 0600 key readable by the container, keeping the key", () => {
      mkdirSync(join(tmpDir, "secrets"), { recursive: true });
      writeFileSync(vaultKeyFile("default"), "existing-key\n", { mode: 0o600 });
      chmodSync(vaultKeyFile("default"), 0o600);

      ensureVaultKeyFile("default");

      expect(readFileSync(vaultKeyFile("default"), "utf-8")).toBe("existing-key\n");
      expect(statSync(vaultKeyFile("default")).mode & 0o777).toBe(0o644);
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
