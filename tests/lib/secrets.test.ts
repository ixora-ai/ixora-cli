import { describe, it, expect, vi } from "vitest";

// The real module (tests/setup.ts mocks it): the live tests below use the OS store.
vi.unmock("../../src/lib/secrets.js");

import {
  isRef,
  parseRef,
  refBackend,
  resolveRef,
  resolveEnvSecrets,
  keyringAvailable,
  keyringSet,
  keyringDelete,
  sealSecret,
} from "../../src/lib/secrets.js";

describe("secrets", () => {
  describe("isRef / parseRef", () => {
    it("detects references by prefix", () => {
      expect(isRef("ref+keyring://MY_KEY")).toBe(true);
      expect(isRef("ref+cmd://echo hi")).toBe(true);
      expect(isRef("sk-ant-plaintext")).toBe(false);
      expect(isRef("")).toBe(false);
    });

    it("parses backend and path", () => {
      expect(parseRef("ref+keyring://SYSTEM_PROD_PASS")).toEqual({
        backend: "keyring",
        path: "SYSTEM_PROD_PASS",
      });
      expect(parseRef('ref+cmd://op read "op://vault/item"')).toEqual({
        backend: "cmd",
        path: 'op read "op://vault/item"',
      });
    });

    it("throws on malformed references", () => {
      expect(() => parseRef("ref+keyring:MY_KEY")).toThrow(/malformed/);
    });

    it("refBackend never throws", () => {
      expect(refBackend("ref+keyring://X")).toBe("keyring");
      expect(refBackend("ref+garbage")).toBe("unknown");
    });
  });

  describe("cmd backend", () => {
    it("resolves to trimmed command stdout", () => {
      expect(resolveRef("ref+cmd://echo hello-secret")).toBe("hello-secret");
    });

    it("preserves internal whitespace, trims trailing newlines only", () => {
      expect(resolveRef("ref+cmd://printf 'a b\\n'")).toBe("a b");
    });

    it("throws with the exit code only, never the command's output", () => {
      let message = "";
      try {
        resolveRef("ref+cmd://sh -c 'echo s3cret-in-stderr >&2; exit 3'");
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toBe("the command exited 3; run it yourself to see why");
    });

    it("rejects an empty command", () => {
      expect(() => resolveRef("ref+cmd://   ")).toThrow(/empty command/);
    });
  });

  describe("unknown backend", () => {
    it("names the backend and the supported set", () => {
      expect(() => resolveRef("ref+vault://path")).toThrow(
        /unknown secret backend 'vault'/,
      );
    });
  });

  describe("resolveEnvSecrets", () => {
    it("collects all failures instead of throwing on the first", () => {
      const { resolved, failures } = resolveEnvSecrets({
        GOOD: "ref+cmd://echo ok",
        BAD_ONE: "ref+cmd://exit 1",
        BAD_TWO: "ref+nope://x",
      });
      expect(resolved).toEqual({ GOOD: "ok" });
      expect(failures.map((f) => f.key).sort()).toEqual(["BAD_ONE", "BAD_TWO"]);
      expect(failures.every((f) => f.message.length > 0)).toBe(true);
    });

    it("returns empty results for empty input", () => {
      expect(resolveEnvSecrets({})).toEqual({ resolved: {}, failures: [] });
    });
  });

  // Real OS credential store — runs where a keyring is usable (macOS dev
  // machines), skips on headless CI (no Secret Service daemon).
  describe.skipIf(!keyringAvailable())("keyring backend (live)", () => {
    const ACCOUNT = "__ixora_test_entry__";

    it("round-trips set → resolve → delete", () => {
      keyringSet(ACCOUNT, "s3cret-value");
      expect(resolveRef(`ref+keyring://${ACCOUNT}`)).toBe("s3cret-value");
      keyringDelete(ACCOUNT);
      expect(() => resolveRef(`ref+keyring://${ACCOUNT}`)).toThrow(
        /not found in the OS keyring/,
      );
    });

    it("sealSecret stores and returns the ref string", () => {
      const ref = sealSecret(ACCOUNT, "sealed");
      expect(ref).toBe(`ref+keyring://${ACCOUNT}`);
      expect(resolveRef(ref)).toBe("sealed");
      keyringDelete(ACCOUNT);
    });
  });
});
