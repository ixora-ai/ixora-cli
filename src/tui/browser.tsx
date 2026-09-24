import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, render, useApp, useInput, useWindowSize } from "ink";
import { Spinner } from "@inkjs/ui";
import { allocateWidths, fitCount, lastTop, scrollTop, textWidth, wrappedHeight } from "./layout.js";
import type { Column, Line, PageMeta, Source, Tone } from "./types.js";

// The interactive browser behind `ixora sessions browse` / `traces browse`:
// a header, a scrolling table, a detail pane, and a footer of key hints.
// Loaded only on that path (dynamic import), so no other command pays for Ink.

const GAP = 2;
const ENRICH_CONCURRENCY = 4;
const LIST_HINTS = "j/k ↑↓ move  PgUp/PgDn  / filter  ⏎ open  w wide  y copy id  r refresh  q quit";
const DETAIL_HINTS = "j/k ↑↓ scroll  PgUp/PgDn  Esc back  w wide  y copy id  r refresh  q quit";

export interface BrowserProps<T> {
  source: Source<T>;
  /** The instance label, as `… on <instance>` names it elsewhere. */
  instance: string;
  /** Who the CLI is signed in as; resolves undefined when unknown. */
  user?: () => Promise<string | undefined>;
  /** Put text on the clipboard; false when there is none to use. */
  copy: (text: string) => boolean;
  /** The user-facing message for a failed call. */
  describeError: (err: unknown) => string;
  /** Fixed viewport (tests); defaults to the terminal's size. */
  size?: { columns: number; rows: number };
}

interface Detail<T> {
  id: string;
  row: T;
  lines?: Line[];
  error?: string;
  top: number;
}

function matches<T>(columns: Column<T>[], row: T, needle: string): boolean {
  const n = needle.toLowerCase();
  return columns.some((c) => c.text(row, true).toLowerCase().includes(n));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function Browser<T>(props: BrowserProps<T>): React.JSX.Element {
  const { source, instance, copy, describeError } = props;
  const { exit } = useApp();
  const terminal = useWindowSize();
  const width = props.size?.columns ?? terminal.columns;
  const height = props.size?.rows ?? terminal.rows;

  const [rows, setRows] = useState<T[]>([]);
  const [meta, setMeta] = useState<PageMeta>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  const [cursor, setCursor] = useState(0);
  const [filter, setFilter] = useState("");
  const [filtering, setFiltering] = useState(false);
  const [wide, setWide] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone?: Tone }>();
  const [detail, setDetail] = useState<Detail<T>>();
  const [user, setUser] = useState<string>();
  // Bumped by every (re)load so late answers from an older load are dropped.
  const generation = useRef(0);
  const moreFailed = useRef(false);
  const top = useRef(0);

  const enrich = useCallback(
    (list: T[], gen: number) => {
      const fill = source.enrich;
      if (!fill) return;
      const queue = [...list];
      const worker = async (): Promise<void> => {
        for (let row = queue.shift(); row !== undefined; row = queue.shift()) {
          const id = source.id(row);
          let next: T;
          try {
            next = await fill(row);
          } catch {
            continue; // a rejection here would reach the process handler and skip terminal restore
          }
          if (gen !== generation.current) return;
          setRows((prev) => prev.map((r) => (source.id(r) === id ? next : r)));
        }
      };
      for (let i = 0; i < ENRICH_CONCURRENCY; i++) void worker();
    },
    [source],
  );

  const load = useCallback(
    async (keepId?: string) => {
      const gen = ++generation.current;
      moreFailed.current = false;
      setLoading(true);
      setError(undefined);
      try {
        const page = await source.load(1);
        if (gen !== generation.current) return;
        setRows(page.rows);
        setMeta(page.meta);
        const at = keepId ? page.rows.findIndex((r) => source.id(r) === keepId) : -1;
        setCursor(Math.max(0, at));
        enrich(page.rows, gen);
      } catch (err) {
        if (gen === generation.current) setError(describeError(err));
      } finally {
        if (gen === generation.current) setLoading(false);
      }
    },
    [source, describeError, enrich],
  );

  const loadMore = useCallback(async () => {
    if (!meta || meta.page >= meta.total_pages || loading || loadingMore || moreFailed.current) return;
    const gen = generation.current;
    setLoadingMore(true);
    try {
      const page = await source.load(meta.page + 1);
      if (gen !== generation.current) return;
      setRows((prev) => {
        const seen = new Set(prev.map(source.id));
        return [...prev, ...page.rows.filter((r) => !seen.has(source.id(r)))];
      });
      setMeta(page.meta ?? { ...meta, page: meta.page + 1 });
      enrich(page.rows, gen);
    } catch (err) {
      moreFailed.current = true;
      setNotice({ text: `Could not load more: ${describeError(err)}`, tone: "red" });
    } finally {
      setLoadingMore(false);
    }
  }, [meta, loading, loadingMore, source, describeError, enrich]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let live = true;
    props.user?.().then(
      (name) => live && setUser(name),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [props.user]);

  const openDetail = useCallback(
    (row: T) => {
      const id = source.id(row);
      setDetail({ id, row, top: 0 });
      source.detail(row).then(
        (lines) => setDetail((d) => (d?.id === id ? { ...d, lines, error: undefined } : d)),
        (err: unknown) => setDetail((d) => (d?.id === id ? { ...d, error: describeError(err) } : d)),
      );
    },
    [source, describeError],
  );

  // ── Layout ──
  const visible = useMemo(
    () => (filter ? rows.filter((r) => matches(source.columns, r, filter)) : rows),
    [rows, filter, source],
  );
  const cur = clamp(cursor, 0, Math.max(0, visible.length - 1));
  const widths = useMemo(
    () =>
      allocateWidths(
        source.columns.map((c) => ({
          header: c.header,
          max: c.max,
          grow: c.grow,
          values: rows.map((r) => c.text(r, wide)),
        })),
        width - 1 - GAP * source.columns.length,
        wide,
      ),
    [rows, wide, width, source],
  );
  const listBody = Math.max(1, height - 4); // header, column titles, two footer lines
  const rowHeight = (i: number): number => {
    const row = visible[i];
    if (!wide || row === undefined) return 1;
    return wrappedHeight(source.columns.map((c) => c.text(row, true)), widths);
  };
  // Keep the cursor on screen, and never leave blank space below the last row
  // (after a resize, a wide toggle, or a narrowing filter).
  top.current = scrollTop(
    rowHeight,
    Math.min(top.current, lastTop(rowHeight, visible.length, listBody)),
    cur,
    listBody,
  );
  const shown = fitCount(rowHeight, top.current, visible.length, listBody);

  const detailBody = Math.max(1, height - 3); // header, two footer lines
  const lines = detail?.lines ?? [];
  const lineHeight = (i: number): number =>
    wide ? Math.max(1, Math.ceil(textWidth(lines[i]?.text ?? "") / Math.max(1, width))) : 1;
  const maxDetailTop = lastTop(lineHeight, lines.length, detailBody);
  const detailTop = clamp(detail?.top ?? 0, 0, maxDetailTop);
  const detailShown = fitCount(lineHeight, detailTop, lines.length, detailBody);

  // Near the end of what is loaded, fetch the next page like `list --page` would.
  useEffect(() => {
    if (!filter && !detail && visible.length > 0 && cur >= visible.length - 1) void loadMore();
  }, [cur, visible.length, filter, detail, loadMore]);

  // ── Keys ──
  const copyId = (id: string): void => {
    setNotice(
      copy(id)
        ? { text: `Copied ${id}`, tone: "green" }
        : { text: `No clipboard in this terminal; select the id: ${id}` },
    );
  };

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      exit();
      return;
    }
    if (filtering) {
      if (key.escape) {
        setFilter("");
        setFiltering(false);
      } else if (key.return) {
        setFiltering(false);
      } else if (key.backspace || key.delete) {
        setFilter((f) => f.slice(0, -1));
      } else if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        setCursor((c) => clamp(Math.min(c, visible.length - 1) + delta, 0, Math.max(0, visible.length - 1)));
        return;
      } else if (input && !key.ctrl && !key.meta) {
        setFilter((f) => f + input);
      }
      setCursor(0);
      return;
    }

    setNotice(undefined);
    if (input === "q") {
      exit();
      return;
    }
    if (input === "w") {
      setWide((w) => !w);
      return;
    }

    if (detail) {
      const scroll = (delta: number): void =>
        setDetail((d) => (d ? { ...d, top: clamp(Math.min(d.top, maxDetailTop) + delta, 0, maxDetailTop) } : d));
      if (key.escape || key.backspace || key.delete) setDetail(undefined);
      else if (key.upArrow || input === "k") scroll(-1);
      else if (key.downArrow || input === "j") scroll(1);
      else if (key.pageUp) scroll(-detailBody);
      else if (key.pageDown) scroll(detailBody);
      else if (input === "y") copyId(detail.id);
      else if (input === "r") openDetail(detail.row);
      return;
    }

    const last = Math.max(0, visible.length - 1);
    const move = (delta: number): void => setCursor((c) => clamp(Math.min(c, last) + delta, 0, last));
    if (key.upArrow || input === "k") move(-1);
    else if (key.downArrow || input === "j") move(1);
    else if (key.pageUp) move(-Math.max(1, shown));
    else if (key.pageDown) move(Math.max(1, shown));
    else if (input === "/") setFiltering(true);
    else if (key.escape && filter) {
      setFilter("");
      setCursor(0);
    } else if (key.return) {
      const row = visible[cur];
      if (row !== undefined) openDetail(row);
    } else if (input === "y") {
      const row = visible[cur];
      if (row !== undefined) copyId(source.id(row));
    } else if (input === "r") {
      const row = visible[cur];
      void load(row === undefined ? undefined : source.id(row));
    }
  });

  // ── Render ──
  const count = meta
    ? `${rows.length} of ${meta.total_count} ${source.noun}`
    : `${rows.length} ${source.noun}`;
  const header = (
    <Box height={1} flexShrink={0}>
      <Text wrap="truncate-end">
        <Text bold color="cyan">
          ixora {source.noun}
        </Text>
        {detail ? <Text bold> › {detail.id}</Text> : null}
        <Text dimColor> · instance </Text>
        <Text>{instance}</Text>
        <Text dimColor> · user </Text>
        <Text>{user ?? "?"}</Text>
        <Text dimColor> · {count}</Text>
        {filter ? <Text dimColor> · {visible.length} match</Text> : null}
        {wide ? <Text color="yellow"> · wide</Text> : null}
      </Text>
    </Box>
  );

  let status: React.JSX.Element;
  if (filtering) {
    status = (
      <Text wrap="truncate-end">
        <Text color="cyan">/</Text>
        {filter}
        <Text inverse> </Text>
        <Text dimColor>  ⏎ keep · Esc clear</Text>
      </Text>
    );
  } else if (notice) {
    status = (
      <Text wrap="truncate-end" color={notice.tone}>
        {notice.text}
      </Text>
    );
  } else if (detail && lines.length > 0) {
    status = (
      <Text dimColor wrap="truncate-end">
        lines {detailTop + 1}–{Math.min(lines.length, detailTop + detailShown)} of {lines.length}
      </Text>
    );
  } else if ((loading && rows.length > 0) || loadingMore) {
    status = <Spinner label={loadingMore ? `Loading more ${source.noun}…` : "Refreshing…"} />;
  } else if (filter) {
    status = (
      <Text dimColor wrap="truncate-end">
        filter /{filter} · Esc clears
      </Text>
    );
  } else {
    status = <Text> </Text>;
  }

  let body: React.JSX.Element;
  if (detail) {
    body = (
      <Box flexDirection="column" height={detailBody} overflow="hidden">
        {detail.error ? (
          <Text color="red">Error: {detail.error}</Text>
        ) : !detail.lines ? (
          <Spinner label="Loading…" />
        ) : (
          lines.slice(detailTop, detailTop + detailShown).map((line, i) => (
            <Text
              key={detailTop + i}
              wrap={wide ? "wrap" : "truncate-end"}
              color={line.tone}
              bold={line.bold}
              dimColor={line.dim}
            >
              {line.text || " "}
            </Text>
          ))
        )}
      </Box>
    );
  } else {
    const titles = (
      <Box height={1} flexShrink={0} columnGap={GAP}>
        <Box width={1} />
        {source.columns.map((c, i) => (
          <Box key={c.header} width={widths[i]} flexShrink={0} justifyContent={c.align === "right" ? "flex-end" : "flex-start"}>
            <Text bold dimColor wrap="truncate-end">
              {c.header}
            </Text>
          </Box>
        ))}
      </Box>
    );
    let content: React.ReactNode;
    if (loading && rows.length === 0) content = <Spinner label={`Loading ${source.noun}…`} />;
    else if (error)
      content = (
        <Text color="red" wrap="wrap">
          Error: {error} <Text dimColor>(r to retry)</Text>
        </Text>
      );
    else if (visible.length === 0)
      content = <Text dimColor>{filter ? `No ${source.noun} match /${filter}.` : `No ${source.noun} found.`}</Text>;
    else
      content = visible.slice(top.current, top.current + shown).map((row, i) => {
        const selected = top.current + i === cur;
        return (
          <Box key={source.id(row)} columnGap={GAP} flexShrink={0}>
            <Box width={1} flexShrink={0}>
              <Text color="cyan" bold>
                {selected ? "›" : " "}
              </Text>
            </Box>
            {source.columns.map((c, j) => (
              <Box
                key={c.header}
                width={widths[j]}
                flexShrink={0}
                justifyContent={c.align === "right" ? "flex-end" : "flex-start"}
              >
                <Text
                  wrap={wide ? "wrap" : "truncate-end"}
                  bold={selected}
                  color={selected ? "cyan" : c.tone?.(row)}
                >
                  {c.text(row, wide)}
                </Text>
              </Box>
            ))}
          </Box>
        );
      });
    body = (
      <Box flexDirection="column" height={listBody + 1} overflow="hidden">
        {titles}
        {content}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} height={height}>
      {header}
      {body}
      <Box height={1} flexShrink={0}>{status}</Box>
      <Box height={1} flexShrink={0}>
        <Text dimColor wrap="truncate-end">
          {detail ? DETAIL_HINTS : LIST_HINTS}
        </Text>
      </Box>
    </Box>
  );
}

/** Run the browser full screen until the user quits; the terminal is restored on exit. */
export async function startBrowser<T>(props: BrowserProps<T>): Promise<void> {
  const app = render(<Browser {...props} />, { alternateScreen: true, exitOnCtrlC: true });
  await app.waitUntilExit();
}
