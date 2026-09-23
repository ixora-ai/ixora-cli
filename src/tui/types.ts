// Contracts between the interactive browser (browser.tsx) and what it browses
// (sources.ts). Kept free of Ink/React so sources stay plain data code.

export type Tone = "green" | "red" | "yellow" | "cyan" | "magenta" | "gray";

/** One line of a detail pane. */
export interface Line {
  text: string;
  tone?: Tone;
  bold?: boolean;
  dim?: boolean;
}

export interface Column<T> {
  header: string;
  /** Cell text; `wide` asks for the untruncated form (a full id, not its prefix). */
  text: (row: T, wide: boolean) => string;
  /** Upper bound on the column's width outside wide mode. */
  max?: number;
  /** Takes the space the other columns leave. */
  grow?: boolean;
  align?: "right";
  tone?: (row: T) => Tone | undefined;
}

/** The `meta` block of an AgentOS list response. */
export interface PageMeta {
  page: number;
  limit: number;
  total_pages: number;
  total_count: number;
}

export interface Page<T> {
  rows: T[];
  meta?: PageMeta;
}

export interface Source<T> {
  /** Plural noun for the header: "sessions". */
  noun: string;
  columns: Column<T>[];
  id: (row: T) => string;
  /** Fetch one page (1-based), as the matching `list` command does. */
  load: (page: number) => Promise<Page<T>>;
  /** Fill in per-row data the list call lacks; must not throw. */
  enrich?: (row: T) => Promise<T>;
  detail: (row: T) => Promise<Line[]>;
}
