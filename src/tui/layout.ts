// Pure layout arithmetic for the browser: column widths and which rows fit.
// Widths count code points; Ink does the exact measuring and truncating, so an
// estimate that is off for a wide glyph costs at most a clipped row.

export function textWidth(text: string): number {
  return [...text].length;
}

export interface ColumnSpec {
  header: string;
  max?: number;
  grow?: boolean;
  values: string[];
}

/** A growing column keeps at least this many cells before fixed columns give way. */
const GROW_FLOOR = 16;

/**
 * Widths that fit `available` cells: fixed columns take their content width
 * (capped at `max` unless `wide`), growing columns share what is left, and if
 * the fixed columns crowd the growing ones below GROW_FLOOR, the widest fixed
 * columns give way (their cells then truncate, or wrap in wide mode).
 */
export function allocateWidths(
  specs: ColumnSpec[],
  available: number,
  wide: boolean,
): number[] {
  const natural = specs.map((s) =>
    Math.max(textWidth(s.header), ...s.values.map(textWidth)),
  );
  const widths = specs.map((s, i) => {
    if (s.grow) return 0;
    const n = natural[i] ?? 0;
    return wide || s.max === undefined ? n : Math.min(n, s.max);
  });

  const floors = specs.map((s, i) =>
    s.grow
      ? Math.min(natural[i] ?? 0, Math.max(textWidth(s.header), GROW_FLOOR))
      : Math.min(textWidth(s.header), 4),
  );
  const growFloor = sum(specs.map((s, i) => (s.grow ? (floors[i] ?? 0) : 0)));
  let over = sum(widths) + growFloor - available;
  while (over > 0) {
    let widest = -1;
    for (let i = 0; i < widths.length; i++) {
      if (specs[i]?.grow) continue;
      if ((widths[i] ?? 0) <= (floors[i] ?? 0)) continue;
      if (widest < 0 || (widths[i] ?? 0) > (widths[widest] ?? 0)) widest = i;
    }
    if (widest < 0) break;
    widths[widest] = (widths[widest] ?? 0) - 1;
    over--;
  }

  const growing = specs
    .map((s, i) => (s.grow ? i : -1))
    .filter((i) => i >= 0)
    .sort((a, b) => (natural[a] ?? 0) - (natural[b] ?? 0));
  let rest = available - sum(widths);
  growing.forEach((index, k) => {
    const share = Math.floor(rest / (growing.length - k));
    const width = Math.max(floors[index] ?? 1, Math.min(natural[index] ?? 0, share));
    widths[index] = width;
    rest -= width;
  });
  return widths;
}

/** Lines a row takes when its cells wrap inside `widths`. */
export function wrappedHeight(cells: string[], widths: number[]): number {
  let height = 1;
  cells.forEach((cell, i) => {
    const width = Math.max(1, widths[i] ?? 1);
    height = Math.max(height, Math.ceil(textWidth(cell) / width) || 1);
  });
  return height;
}

/** The first row to draw so that `cursor` is on screen, moving `top` as little as possible. */
export function scrollTop(
  heights: (i: number) => number,
  top: number,
  cursor: number,
  body: number,
): number {
  let first = Math.max(0, Math.min(top, cursor));
  let used = 0;
  for (let i = first; i <= cursor; i++) used += heights(i);
  while (first < cursor && used > body) {
    used -= heights(first);
    first++;
  }
  return first;
}

/** How many items from `top` fit in `body` lines (at least one). */
export function fitCount(
  heights: (i: number) => number,
  top: number,
  total: number,
  body: number,
): number {
  let used = 0;
  let count = 0;
  for (let i = top; i < total; i++) {
    used += heights(i);
    if (used > body && count > 0) break;
    count++;
  }
  return count;
}

/** The largest `top` that still fills the view: scrolling past it shows blank space. */
export function lastTop(
  heights: (i: number) => number,
  total: number,
  body: number,
): number {
  let used = 0;
  for (let i = total - 1; i >= 0; i--) {
    used += heights(i);
    if (used > body) return Math.min(total - 1, i + 1);
  }
  return 0;
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
