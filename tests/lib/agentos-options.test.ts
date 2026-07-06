import { describe, it, expect } from "vitest";
import { InvalidArgumentError } from "commander";
import {
  parsePositiveInt,
  parseNonNegativeInt,
} from "../../src/lib/agentos-options.js";

// Client-side validation for numeric options (--limit/--page/etc.). Bad
// values must be rejected before any network call — against an unreachable
// instance an unvalidated value round-trips and surfaces as a misleading
// connection error instead of an input error.

describe("parsePositiveInt", () => {
  it("parses valid positive integers", () => {
    expect(parsePositiveInt("1")).toBe(1);
    expect(parsePositiveInt("20")).toBe(20);
    expect(parsePositiveInt(" 5 ")).toBe(5);
  });

  it.each(["0", "-5", "abc", "5x", "1.5", ""])(
    "rejects %j with InvalidArgumentError",
    (v) => {
      expect(() => parsePositiveInt(v)).toThrow(InvalidArgumentError);
    },
  );
});

describe("parseNonNegativeInt", () => {
  it("parses zero and positive integers", () => {
    expect(parseNonNegativeInt("0")).toBe(0);
    expect(parseNonNegativeInt("3")).toBe(3);
  });

  it.each(["-1", "abc", "2x", ""])(
    "rejects %j with InvalidArgumentError",
    (v) => {
      expect(() => parseNonNegativeInt(v)).toThrow(InvalidArgumentError);
    },
  );
});
