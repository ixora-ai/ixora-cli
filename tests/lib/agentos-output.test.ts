import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { selectFields } from "../../src/lib/agentos-output.js";

// Regression for #73: `--json <fields>` silently dropped any field absent
// from a row. When a requested field matched *zero* rows (e.g. `id` on
// traces, which use `trace_id`), the command printed an array of `{}` and
// exited 0 with no signal. selectFields must warn on stderr when a field
// matches nothing — while keeping sparse per-row projection silent.

describe("selectFields — zero-match field warning", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stderr = () => stderrSpy.mock.calls.map((c) => String(c[0])).join("");

  it("warns when a requested field matches no rows in a list", () => {
    const rows = [
      { trace_id: "t1", status: "ok" },
      { trace_id: "t2", status: "ok" },
    ];

    const result = selectFields(rows, "id");

    expect(result).toEqual([{}, {}]); // projection unchanged
    expect(stderr()).toContain("Warning:");
    expect(stderr()).toContain('Field "id" did not match any rows');
  });

  it("warns once per missing field, not per row", () => {
    const rows = [{ trace_id: "t1" }, { trace_id: "t2" }, { trace_id: "t3" }];

    selectFields(rows, "id,name");

    const warnings = stderr().match(/Warning:/g) ?? [];
    expect(warnings).toHaveLength(2);
    expect(stderr()).toContain('Field "id" did not match any rows');
    expect(stderr()).toContain('Field "name" did not match any rows');
  });

  it("stays silent when the field matches only some rows (sparse projection)", () => {
    const rows = [{ id: "a", extra: 1 }, { id: "b" }];

    const result = selectFields(rows, "id,extra");

    expect(result).toEqual([{ id: "a", extra: 1 }, { id: "b" }]);
    expect(stderr()).toBe("");
  });

  it("stays silent on an empty result set (no rows says nothing about field names)", () => {
    const result = selectFields([], "id");

    expect(result).toEqual([]);
    expect(stderr()).toBe("");
  });

  it("warns for a missing field on a single detail object", () => {
    const result = selectFields({ trace_id: "t1", status: "ok" }, "id");

    expect(result).toEqual({});
    expect(stderr()).toContain('Field "id" did not match any rows');
  });

  it("stays silent when all requested fields exist on the detail object", () => {
    const result = selectFields({ id: "a", name: "n" }, "id,name");

    expect(result).toEqual({ id: "a", name: "n" });
    expect(stderr()).toBe("");
  });
});
