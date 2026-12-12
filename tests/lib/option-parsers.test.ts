import { describe, expect, it } from "vitest";
import { InvalidArgumentError } from "commander";
import { parsePositiveSeconds, parseThreshold } from "../../src/lib/agentos-options.js";

describe("parsePositiveSeconds (--timeout)", () => {
  it("accepts a number of seconds above zero", () => {
    expect(parsePositiveSeconds("5")).toBe(5);
    expect(parsePositiveSeconds("0.5")).toBe(0.5);
  });

  it.each(["abc", "0", "-3", "", "5x", "Infinity"])("refuses %j", (value) => {
    expect(() => parsePositiveSeconds(value)).toThrow(InvalidArgumentError);
  });
});

describe("parseThreshold (evals --threshold)", () => {
  it("accepts an integer from 1 to 10", () => {
    expect(parseThreshold("1")).toBe(1);
    expect(parseThreshold("10")).toBe(10);
  });

  it.each(["7.5", "0", "11", "abc"])("refuses %j", (value) => {
    expect(() => parseThreshold(value)).toThrow(InvalidArgumentError);
  });
});
