import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { Browser, type BrowserProps } from "../../src/tui/browser.js";
import type { Page, Source } from "../../src/tui/types.js";

// The interactive browser against an in-memory source: no network, fixed
// viewport. Keys are written the way a terminal sends them.

const KEY = {
  down: "\u001B[B",
  up: "\u001B[A",
  pageDown: "\u001B[6~",
  enter: "\r",
  escape: "\u001B",
  backspace: "\u007F",
};

interface Row {
  id: string;
  name: string;
  owner: string;
}

const ROWS: Row[] = Array.from({ length: 12 }, (_, i) => ({
  id: `id${String(i).padStart(2, "0")}-aaaaaaaa-bbbbbbbb-cccccccc`,
  name: `session number ${i}`,
  owner: i % 2 ? "bob" : "alice",
}));

function fixture(overrides: Partial<Source<Row>> = {}, pages: Row[][] = [ROWS]): Source<Row> {
  return {
    noun: "sessions",
    columns: [
      { header: "ID", text: (r, wide) => (wide ? r.id : r.id.slice(0, 4)) },
      { header: "USER", text: (r) => r.owner },
      { header: "NAME", grow: true, text: (r) => r.name },
    ],
    id: (r) => r.id,
    load: vi.fn(async (page: number): Promise<Page<Row>> => ({
      rows: pages[page - 1] ?? [],
      meta: {
        page,
        limit: pages[0]!.length,
        total_pages: pages.length,
        total_count: pages.flat().length,
      },
    })),
    detail: vi.fn(async (r: Row) => [{ text: `Detail for ${r.id}` }, { text: `Owner ${r.owner}` }]),
    ...overrides,
  };
}

function mount(props: Partial<BrowserProps<Row>> & { source: Source<Row> }) {
  const copy = vi.fn(() => true);
  const app = render(
    <Browser
      instance="test-instance"
      user={async () => "admin"}
      copy={copy}
      describeError={(err) => (err instanceof Error ? err.message : String(err))}
      size={{ columns: 100, rows: 10 }}
      {...props}
    />,
  );
  const frame = () => app.lastFrame() ?? "";
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      app.stdin.write(key);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const until = (text: string) => vi.waitFor(() => expect(frame()).toContain(text));
  return { ...app, frame, press, until, copy };
}

/** The line the cursor marker is on. */
function selected(frame: string): string {
  return frame.split("\n").find((l) => l.startsWith("›")) ?? "";
}

afterEach(() => {
  cleanup();
});

describe("Browser", () => {
  it("renders the header, the column titles, rows and key hints", async () => {
    const ui = mount({ source: fixture() });
    await ui.until("session number 0");
    const frame = ui.frame();
    expect(frame).toContain("ixora sessions");
    expect(frame).toContain("instance test-instance");
    expect(frame).toContain("user admin");
    expect(frame).toContain("12 of 12 sessions");
    expect(frame).toMatch(/ID\s+USER\s+NAME/);
    expect(frame).toContain("q quit");
    expect(selected(frame)).toContain("session number 0");
  });

  it("moves with j/k and the arrows, and scrolls to keep the cursor visible", async () => {
    const ui = mount({ source: fixture() });
    await ui.until("session number 0");
    await ui.press("j", KEY.down);
    expect(selected(ui.frame())).toContain("session number 2");
    await ui.press("k");
    expect(selected(ui.frame())).toContain("session number 1");
    // 10 rows: header + titles + 6 body + 2 footer lines
    await ui.press(KEY.pageDown, KEY.pageDown);
    expect(selected(ui.frame())).toContain("session number 11");
    expect(ui.frame()).not.toContain("session number 0 ");
    await ui.press(KEY.up);
    expect(selected(ui.frame())).toContain("session number 10");
  });

  it("filters on / over the visible fields, and Esc clears", async () => {
    const ui = mount({ source: fixture() });
    await ui.until("session number 0");
    await ui.press("/", "b", "o", "b");
    expect(ui.frame()).toContain("/bob");
    expect(ui.frame()).toContain("6 match");
    expect(ui.frame()).not.toContain("alice");
    await ui.press(KEY.backspace, KEY.backspace, KEY.backspace, "1", "1");
    expect(ui.frame()).toContain("1 match");
    expect(selected(ui.frame())).toContain("session number 11");
    await ui.press(KEY.enter); // keep the filter, leave the box
    expect(ui.frame()).toContain("filter /11");
    await ui.press(KEY.escape);
    await vi.waitFor(() => expect(ui.frame()).toContain("session number 0"));
    expect(ui.frame()).not.toContain("match");
  });

  it("opens a detail pane on Enter and goes back on Esc and Backspace", async () => {
    const source = fixture();
    const ui = mount({ source });
    await ui.until("session number 0");
    await ui.press("j", KEY.enter);
    await ui.until(`Detail for ${ROWS[1]!.id}`);
    expect(ui.frame()).toContain("Owner bob");
    expect(ui.frame()).toContain("Esc back");
    expect(source.detail).toHaveBeenCalledWith(ROWS[1]);
    await ui.press(KEY.escape);
    await ui.until("session number 0");
    expect(selected(ui.frame())).toContain("session number 1");
    await ui.press(KEY.enter);
    await ui.until("Detail for");
    await ui.press(KEY.backspace);
    await ui.until("session number 0");
  });

  it("shows a detail error inline", async () => {
    const ui = mount({
      source: fixture({ detail: vi.fn().mockRejectedValue(new Error("trace not found")) }),
    });
    await ui.until("session number 0");
    await ui.press(KEY.enter);
    await ui.until("Error: trace not found");
  });

  it("w toggles wide: full ids instead of short ones", async () => {
    const ui = mount({ source: fixture() });
    await ui.until("session number 0");
    expect(ui.frame()).not.toContain(ROWS[0]!.id);
    await ui.press("w");
    expect(ui.frame()).toContain(ROWS[0]!.id);
    expect(ui.frame()).toContain("· wide");
    await ui.press("w");
    expect(ui.frame()).not.toContain(ROWS[0]!.id);
  });

  it("y copies the selected id, or prints it when there is no clipboard", async () => {
    const ui = mount({ source: fixture() });
    await ui.until("session number 0");
    await ui.press("y");
    expect(ui.copy).toHaveBeenCalledWith(ROWS[0]!.id);
    expect(ui.frame()).toContain(`Copied ${ROWS[0]!.id}`);

    cleanup();
    const bare = mount({ source: fixture(), copy: () => false });
    await bare.until("session number 0");
    await bare.press("y");
    expect(bare.frame()).toContain(`No clipboard in this terminal; select the id: ${ROWS[0]!.id}`);
    expect(bare.frame()).not.toContain("Copied");
  });

  it("r reloads and keeps the cursor on the same row", async () => {
    const source = fixture();
    const ui = mount({ source });
    await ui.until("session number 0");
    await ui.press("j", "j", "r");
    await vi.waitFor(() => expect(source.load).toHaveBeenCalledTimes(2));
    await ui.until("session number 0");
    expect(selected(ui.frame())).toContain("session number 2");
  });

  it("loads the next page when the cursor reaches the last loaded row", async () => {
    const source = fixture({}, [ROWS.slice(0, 3), ROWS.slice(3, 6)]);
    const ui = mount({ source });
    await ui.until("3 of 6 sessions");
    await ui.press("j", "j");
    await ui.until("6 of 6 sessions");
    expect(source.load).toHaveBeenLastCalledWith(2);
    await ui.press("j");
    expect(selected(ui.frame())).toContain("session number 3");
  });

  it("fills per-row data through enrich", async () => {
    const source = fixture({
      columns: [
        { header: "ID", text: (r) => r.id.slice(0, 4) },
        { header: "NAME", grow: true, text: (r) => r.name },
      ],
      enrich: async (r) => ({ ...r, name: `${r.name} (enriched)` }),
    });
    const ui = mount({ source });
    await ui.until("session number 0 (enriched)");
  });

  it("shows a load error inline and retries on r", async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error("Cannot connect to http://x"))
      .mockResolvedValue({ rows: ROWS.slice(0, 2) });
    const ui = mount({ source: fixture({ load }) });
    await ui.until("Error: Cannot connect to http://x");
    await ui.press("r");
    await ui.until("session number 1");
  });

  it("q quits", async () => {
    const ui = mount({ source: fixture() });
    await ui.until("session number 0");
    await ui.press("q", "j");
    // After exit, keys no longer reach the app: the cursor never moved.
    expect(ui.frames.some((f) => selected(f).includes("session number 1"))).toBe(false);
  });
});
