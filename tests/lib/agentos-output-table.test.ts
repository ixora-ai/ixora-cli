import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "commander";
import {
  calculateColWidths,
  fmt,
  getOutputFormat,
  isWideOutput,
  outputDetail,
  outputList,
  wrapHanging,
} from "../../src/lib/agentos-output.js";

// Human tables: width fitting, priority hiding, formatters and -o wide.
// The JSON cases pin that none of it leaks into -o json / --json / piped output.

// eslint-disable-next-line no-control-regex
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

/** A Command stand-in: outputList only reads optsWithGlobals(). */
function cmdWith(globals: Record<string, unknown>): Command {
  return { optsWithGlobals: () => globals } as unknown as Command;
}

const col = (header: string, natural: number, hint = {}) => ({ header, natural, hint });

describe("calculateColWidths", () => {
  it("keeps natural widths when the terminal width is unknown (piped -o table)", () => {
    expect(calculateColWidths([col("A", 5), col("B", 80)], undefined)).toEqual([5, 80]);
  });

  it("keeps natural widths when everything fits", () => {
    // 5 + 20 + 3 per column = 34 <= 40
    expect(calculateColWidths([col("A", 5), col("B", 20)], 40)).toEqual([5, 20]);
  });

  it("shares the spare width narrowest-first, so short columns stay whole", () => {
    // budget 60 - 9 = 51: the 5-wide column keeps 5, the long ones split 46.
    expect(calculateColWidths([col("A", 5), col("B", 40), col("C", 30)], 60)).toEqual([5, 23, 23]);
  });

  it("never truncates a protected column", () => {
    const widths = calculateColWidths(
      [col("NAME", 30, { protected: true }), col("B", 50), col("C", 50)],
      70,
    );
    expect(widths[0]).toBe(30);
    expect(widths.reduce((a, b) => a! + b!, 0)).toBe(70 - 9);
  });

  it("truncates protected columns only when they alone overflow", () => {
    const widths = calculateColWidths(
      [col("A", 30, { protected: true }), col("B", 30, { protected: true })],
      40,
    );
    expect(widths).toEqual([17, 17]); // 40 - 6
  });

  it("hides the highest-priority-number column first when minimum widths do not fit", () => {
    const columns = [
      col("NAME", 16, { protected: true }),
      col("HOST", 23),
      col("SPECIAL", 30, { priority: 2 }),
      col("ACCESS", 12, { priority: 1 }),
      col("USER", 8),
    ];
    // Minimums 16+12+12+12+8 + 15 overhead = 75 > 60: SPECIAL (priority 2) goes.
    expect(calculateColWidths(columns, 60)).toEqual([16, 12, null, 12, 8]);
    // 48 + 12 = 60 > 50: ACCESS (priority 1) goes next; HOST takes the room.
    expect(calculateColWidths(columns, 50)).toEqual([16, 17, null, null, 8]);
  });

  it("breaks priority ties by hiding the rightmost column", () => {
    const widths = calculateColWidths(
      [col("A", 20), col("B", 20), col("C", 20)],
      35, // minimums 12 * 3 + 9 = 45 > 35; two columns: 24 + 6 = 30 fits
    );
    expect(widths[2]).toBeNull();
    expect(widths[0]).not.toBeNull();
    expect(widths[1]).not.toBeNull();
  });

  it("never hides a protected column", () => {
    const widths = calculateColWidths(
      [col("ID", 36, { protected: true, priority: 9 }), col("B", 20)],
      30,
    );
    expect(widths[0]).not.toBeNull();
    expect(widths[1]).toBeNull();
  });

  it("caps a column at its width hint, except under -o wide", () => {
    expect(calculateColWidths([col("DESC", 200, { width: 40 })], 300)).toEqual([40]);
    expect(calculateColWidths([col("DESC", 200, { width: 40 })], 300, true)).toEqual([200]);
  });

  it("-o wide shows every column at full width, however narrow the terminal", () => {
    expect(
      calculateColWidths([col("A", 50, { priority: 5 }), col("B", 60)], 20, true),
    ).toEqual([50, 60]);
  });
});

describe("fmt", () => {
  const table = { wide: false };
  const wide = { wide: true };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("list: first item and a count of the rest; everything under -o wide", () => {
    expect(fmt.list(["*ALLOBJ", "*SECADM", "*JOBCTL"], {}, table)).toBe("*ALLOBJ +2");
    expect(fmt.list(["one"], {}, table)).toBe("one");
    expect(fmt.list([], {}, table)).toBe("");
    expect(fmt.list(["a", "b"], {}, wide)).toBe("a, b");
    expect(fmt.list("(none)", {}, table)).toBe("(none)");
  });

  it("relativeTime: past and future, ISO strings and epoch seconds", () => {
    vi.setSystemTime(new Date("2026-09-23T12:00:00Z"));
    expect(fmt.relativeTime("2026-09-23T09:00:00Z", {}, table)).toBe("3h ago");
    expect(fmt.relativeTime("2026-09-23T11:59:15Z", {}, table)).toBe("45s ago");
    expect(fmt.relativeTime("2026-09-23T11:59:58Z", {}, table)).toBe("just now");
    expect(fmt.relativeTime("2026-09-21T12:00:00Z", {}, table)).toBe("2d ago");
    expect(fmt.relativeTime("2026-06-23T12:00:00Z", {}, table)).toBe("3mo ago");
    expect(fmt.relativeTime("2024-09-23T12:00:00Z", {}, table)).toBe("2y ago");
    expect(fmt.relativeTime(Date.parse("2026-10-03T12:00:00Z") / 1000, {}, table)).toBe("in 10d");
  });

  it("relativeTime: the full UTC timestamp under -o wide; placeholders pass through", () => {
    expect(fmt.relativeTime("2026-09-23T09:00:00.123456Z", {}, wide)).toBe("2026-09-23T09:00:00Z");
    expect(fmt.relativeTime(1790172600, {}, wide)).toBe("2026-09-23T14:10:00Z");
    expect(fmt.relativeTime("never", {}, table)).toBe("never");
    expect(fmt.relativeTime(null, {}, table)).toBe("");
  });

  it("shortId: UUIDs and long hex ids shorten to 8 characters; others pass through", () => {
    expect(fmt.shortId("2b5e4e56-4ac3-480a-af08-911a89adf592", {}, table)).toBe("2b5e4e56");
    expect(fmt.shortId("82162aaa9edd5bf14bf7de0cb3c8f208", {}, table)).toBe("82162aaa");
    expect(fmt.shortId("deploy-bot", {}, table)).toBe("deploy-bot");
    expect(fmt.shortId("2b5e4e56-4ac3-480a-af08-911a89adf592", {}, wide)).toBe(
      "2b5e4e56-4ac3-480a-af08-911a89adf592",
    );
  });

  it("firstLine: the first non-empty line; all of it under -o wide", () => {
    expect(fmt.firstLine("\n  Reports CPU.\nMore detail.", {}, table)).toBe("Reports CPU.");
    expect(fmt.firstLine("a\nb", {}, wide)).toBe("a\nb");
    expect(fmt.firstLine(undefined, {}, table)).toBe("");
  });
});

describe("getOutputFormat / isWideOutput", () => {
  it("treats -o wide as a table, not JSON", () => {
    expect(getOutputFormat(cmdWith({ output: "wide" }))).toBe("table");
    expect(isWideOutput(cmdWith({ output: "wide" }))).toBe(true);
    expect(isWideOutput(cmdWith({ output: "table" }))).toBe(false);
  });

  it("lets --json win over -o wide", () => {
    expect(getOutputFormat(cmdWith({ output: "wide", json: true }))).toBe("json");
    expect(isWideOutput(cmdWith({ output: "wide", json: true }))).toBe(false);
  });
});

describe("outputList", () => {
  let out: ReturnType<typeof vi.spyOn>;
  let err: ReturnType<typeof vi.spyOn>;
  let columnsEnv: string | undefined;
  let isTTY: PropertyDescriptor | undefined;

  const stdout = (): string => out.mock.calls.map((c) => String(c[0])).join("");
  const stderr = (): string => strip(err.mock.calls.map((c) => String(c[0])).join(""));

  const ROWS = [
    {
      name: "ashedivy@common1",
      host: "common1.iinthecloud.com",
      special: ["*ALLOBJ", "*SECADM", "*JOBCTL", "*SPLCTL"],
      agents: ["system-status", "order-holds"],
      created_at: "2026-09-23T09:00:00Z",
    },
    {
      name: "ohinspect@acmeprod",
      host: "acmeprod.example.com",
      special: [],
      agents: [],
      created_at: "2026-09-22T12:00:00Z",
    },
  ];
  const SPEC = {
    columns: ["NAME", "HOST", "SPECIAL", "AGENTS", "CREATED"],
    keys: ["name", "host", "special", "agents", "created_at"],
    hints: {
      name: { protected: true },
      special: { format: fmt.list, priority: 2 },
      agents: { format: fmt.list, priority: 2 },
      created_at: { format: fmt.relativeTime },
    },
  };
  const META = { page: 1, limit: 20, total_pages: 1, total_count: 2 };

  beforeEach(() => {
    columnsEnv = process.env.COLUMNS;
    isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.setSystemTime(new Date("2026-09-23T12:00:00Z"));
  });

  afterEach(() => {
    if (columnsEnv === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = columnsEnv;
    if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders a header rule, no box, formatted cells, at natural width when piped", async () => {
    delete process.env.COLUMNS;
    await outputList(cmdWith({ output: "table" }), ROWS, SPEC);
    const lines = strip(stdout()).split("\n");
    expect(lines[0]).toMatch(/^\s+NAME\s+HOST\s+SPECIAL\s+AGENTS\s+CREATED$/);
    expect(lines[1]).toMatch(/^\s─+$/);
    expect(lines[2]).toMatch(
      /^\s+ashedivy@common1\s+common1\.iinthecloud\.com\s+\*ALLOBJ \+3\s+system-status \+1\s+3h ago$/,
    );
    expect(lines[3]).toMatch(/^\s+ohinspect@acmeprod\s+acmeprod\.example\.com\s+1d ago$/);
    expect(stdout()).not.toMatch(/[│┌├└]/);
    expect(stderr()).toBe("");
  });

  it("fits COLUMNS, hides the lowest-priority columns and names them in a stderr footer", async () => {
    process.env.COLUMNS = "56";
    await outputList(cmdWith({ output: "table" }), ROWS, SPEC);
    const text = strip(stdout());
    // Never the full 56: a terminal that wraps a line filling its last column
    // would leave a blank line after every row until a resize reflows it.
    for (const line of text.trimEnd().split("\n")) {
      expect(line.length).toBeLessThanOrEqual(55);
    }
    expect(text).toContain("ashedivy@common1"); // protected: whole
    expect(text).toContain("ohinspect@acmeprod");
    expect(text).not.toContain("SPECIAL");
    expect(text).not.toContain("AGENTS");
    expect(stderr()).toBe("2 columns hidden (SPECIAL, AGENTS): -o wide\n");
  });

  it("truncates identifiers in the middle and wraps other text", async () => {
    process.env.COLUMNS = "60";
    await outputList(
      cmdWith({ output: "table" }),
      [{ host: "common1.iinthecloud.example.com", note: "a long free-text note that keeps going" }],
      { columns: ["HOST", "NOTE"], keys: ["host", "note"] },
    );
    const lines = strip(stdout()).trimEnd().split("\n").slice(2);
    expect(lines[0]).toMatch(/^\s+common1\.iin\S*…\S*example\.com\s/); // truncate-middle
    expect(lines.length).toBeGreaterThan(1); // the note continues on the next line
    expect(lines.join(" ").replace(/\s+/g, " ")).toContain("a long free-text note that keeps going");
    expect(stdout()).not.toMatch(/going…|keeps…/);
  });

  it("-o wide shows every column in full with no footer, whatever the width", async () => {
    process.env.COLUMNS = "40";
    await outputList(cmdWith({ output: "wide" }), ROWS, SPEC);
    const text = strip(stdout());
    expect(text).toContain("*ALLOBJ, *SECADM, *JOBCTL, *SPLCTL");
    expect(text).toContain("system-status, order-holds");
    expect(text).toContain("2026-09-23T09:00:00Z");
    expect(text).toContain("common1.iinthecloud.com");
    expect(stderr()).toBe("");
  });

  it("prints 'No items found.' on stderr for an empty table", async () => {
    await outputList(cmdWith({ output: "table" }), [], SPEC);
    expect(stdout()).toBe("");
    expect(stderr()).toBe("No items found.\n");
  });

  describe("JSON output is untouched by hints and formatters", () => {
    const envelope = `${JSON.stringify({ data: ROWS, meta: META }, null, 2)}\n`;

    it("-o json emits the raw rows in the {data, meta} envelope", async () => {
      process.env.COLUMNS = "40";
      await outputList(cmdWith({ output: "json" }), ROWS, { ...SPEC, meta: META });
      expect(stdout()).toBe(envelope);
      expect(stderr()).toBe("");
    });

    it("--json wins over -o wide", async () => {
      await outputList(cmdWith({ output: "wide", json: true }), ROWS, { ...SPEC, meta: META });
      expect(stdout()).toBe(envelope);
    });

    it("piped stdout (no -o) is JSON", async () => {
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      await outputList(cmdWith({}), ROWS, { ...SPEC, meta: META });
      expect(stdout()).toBe(envelope);
    });

    it("--json <fields> projects raw values, not formatted cells", async () => {
      await outputList(cmdWith({ json: "name,special" }), ROWS, SPEC);
      expect(stdout()).toBe(
        `${JSON.stringify(
          ROWS.map((r) => ({ name: r.name, special: r.special })),
          null,
          2,
        )}\n`,
      );
    });
  });
});

describe("outputDetail", () => {
  let out: ReturnType<typeof vi.spyOn>;
  let columnsEnv: string | undefined;
  const stdout = (): string => strip(out.mock.calls.map((c) => String(c[0])).join(""));
  const DESC =
    "Reports CPU, storage, and the busiest active jobs on one IBM i, with a short summary.";

  beforeEach(() => {
    columnsEnv = process.env.COLUMNS;
    out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    if (columnsEnv === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = columnsEnv;
    vi.restoreAllMocks();
  });

  it("wraps long values to the terminal with a hanging indent", () => {
    process.env.COLUMNS = "50";
    outputDetail(cmdWith({ output: "table" }), { id: "system-status", description: DESC }, {
      labels: ["ID", "Description"],
      keys: ["id", "description"],
    });
    expect(stdout()).toBe(
      [
        "ID:           system-status",
        "Description:  Reports CPU, storage, and the",
        "              busiest active jobs on one IBM i,",
        "              with a short summary.",
        "",
      ].join("\n"),
    );
  });

  it("leaves values alone when the width is unknown", () => {
    delete process.env.COLUMNS;
    outputDetail(cmdWith({ output: "table" }), { description: DESC }, {
      labels: ["Description"],
      keys: ["description"],
    });
    expect(stdout()).toBe(`Description:  ${DESC}\n`);
  });

  it("-o json is unchanged", () => {
    process.env.COLUMNS = "50";
    const data = { id: "system-status", description: DESC };
    outputDetail(cmdWith({ output: "json" }), data, { labels: ["ID"], keys: ["id"] });
    expect(stdout()).toBe(`${JSON.stringify(data, null, 2)}\n`);
  });
});

describe("wrapHanging", () => {
  it("indents embedded newlines and breaks words longer than a line", () => {
    expect(wrapHanging("first\nsecond", 4, 80)).toBe("first\n    second");
    expect(wrapHanging("x".repeat(45), 4, 24)).toBe(
      `${"x".repeat(20)}\n    ${"x".repeat(20)}\n    ${"x".repeat(5)}`,
    );
  });

  it("does not wrap styled values or into a sliver of width", () => {
    const styled = "\u001b[1mbold\u001b[22m ".repeat(20);
    expect(wrapHanging(styled, 4, 40)).toBe(styled);
    expect(wrapHanging("a ".repeat(30), 30, 45)).toBe("a ".repeat(30));
  });
});
