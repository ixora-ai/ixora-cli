import { describe, expect, it } from "vitest";
import {
  allocateWidths,
  fitCount,
  lastTop,
  scrollTop,
  wrappedHeight,
} from "../../src/tui/layout.js";

const ones = () => 1;

describe("allocateWidths", () => {
  const specs = [
    { header: "ID", values: ["abcdefgh", "12345678"] },
    { header: "USER", max: 6, values: ["administrator"] },
    { header: "NAME", grow: true, values: ["a long session name here"] },
  ];

  it("sizes fixed columns to content (capped at max) and gives the rest to growing ones", () => {
    expect(allocateWidths(specs, 80, false)).toEqual([8, 6, 24]);
  });

  it("ignores max in wide mode", () => {
    expect(allocateWidths(specs, 80, true)).toEqual([8, 13, 24]);
  });

  it("shrinks a growing column to the space left, but keeps its floor", () => {
    expect(allocateWidths(specs, 30, false)).toEqual([8, 6, 16]);
  });

  it("makes the widest fixed column give way before a growing column drops below its floor", () => {
    const [id, user, name] = allocateWidths(specs, 30, true);
    expect(name).toBe(16);
    expect(id! + user! + name!).toBe(30);
    expect(user).toBeLessThan(13);
  });
});

describe("scrolling", () => {
  it("keeps the cursor on screen, moving top as little as possible", () => {
    expect(scrollTop(ones, 0, 3, 5)).toBe(0);
    expect(scrollTop(ones, 0, 7, 5)).toBe(3);
    expect(scrollTop(ones, 5, 2, 5)).toBe(2);
  });

  it("accounts for rows taller than one line", () => {
    const tall = (i: number) => (i === 2 ? 3 : 1);
    expect(scrollTop(tall, 0, 3, 5)).toBe(1);
    expect(fitCount(tall, 0, 10, 5)).toBe(3);
  });

  it("shows at least one row even when it does not fit", () => {
    expect(fitCount(() => 9, 0, 3, 5)).toBe(1);
  });

  it("lastTop is the largest top that still fills the view", () => {
    expect(lastTop(ones, 10, 4)).toBe(6);
    expect(lastTop(ones, 3, 4)).toBe(0);
  });

  it("wrappedHeight is the tallest cell", () => {
    expect(wrappedHeight(["abcdef", "ab"], [2, 10])).toBe(3);
    expect(wrappedHeight(["", ""], [4, 4])).toBe(1);
  });
});
