/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-number, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, type Component } from "@earendil-works/pi-tui";
import { truncateToWidth } from "../utils.ts";
import type { VimRouter } from "../vim/vim-router.ts";
import { defineComponent } from "./define-component.ts";

/** The house selection glyph: a plain arrow, not Pi's zero-width hardware-cursor marker. */
export const SELECTION_MARKER = "→ ";

export interface SelectableRow {
  /** Stable identity: selection is held by this value, never by index. */
  readonly id: string;
  /** Rendered above the row when it differs from the previous row's header. */
  readonly header?: string;
  /** Extra two-space levels before the row text; selection stays at the left edge. */
  readonly indent?: number;
  /** The row whose expansion owns this row; a group span stays visible with its owner. */
  readonly follows?: string;
  readonly lines: readonly string[];
}

export interface RowListOptions {
  readonly rows: () => readonly SelectableRow[];
  readonly theme: Theme;
  /** Optional: the router self-gates on the shared vim toggle; arrows work regardless. */
  readonly router?: VimRouter["Service"];
  readonly footer?: () => string | undefined;
  /** Visible row lines; the list scrolls to keep the cursor inside. Defaults to no bound. */
  readonly maxLines?: number;
  readonly onSelectionChange?: (id: string | undefined) => void;
  readonly onActivate?: (id: string) => void;
  readonly requestRender?: () => void;
}

export interface RowList {
  readonly render: (width: number) => string[];
  readonly invalidate: () => void;
  readonly handleInput: (data: string) => void;
  readonly selectedId: () => string | undefined;
  readonly select: (id: string) => void;
  readonly component: Component;
}

interface Entry {
  readonly header: boolean;
  readonly id?: string;
  readonly text: string;
  readonly indent: number;
  /** The row whose expansion owns this row; `undefined` for a top-level row. */
  readonly follows: string | undefined;
  readonly selected: boolean;
  /** A detail line under a multi-line row: indented and closed by a rule, never a cursor. */
  readonly continuation: boolean;
  readonly first: boolean;
  readonly last: boolean;
}

const buildEntries = (rows: readonly SelectableRow[], selectedId: string | undefined): Entry[] => {
  const entries: Entry[] = [];
  let previousHeader: string | undefined;
  for (const row of rows) {
    if (row.header !== undefined && row.header !== previousHeader) {
      entries.push({
        header: true,
        text: row.header,
        indent: 0,
        follows: undefined,
        selected: false,
        continuation: false,
        first: false,
        last: false,
      });
    }
    previousHeader = row.header;
    const lines = row.lines;
    for (const [index, line] of lines.entries()) {
      entries.push({
        header: false,
        id: row.id,
        text: line,
        indent: row.indent ?? 0,
        follows: row.follows,
        selected: row.id === selectedId && index === 0,
        continuation: index > 0,
        first: index === 1,
        last: index === lines.length - 1,
      });
    }
  }
  return entries;
};

/** The window that keeps the selected row, its detail span and its open group inside `maxLines`. */
const windowOf = (entries: readonly Entry[], maxLines: number | undefined): readonly Entry[] => {
  if (maxLines === undefined || entries.length <= maxLines) return entries;
  const selectedIndex = entries.findIndex((entry) => entry.selected);
  const selectedLine = selectedIndex === -1 ? 0 : selectedIndex;
  const selectedEntry = entries[selectedLine];
  let first = selectedLine;
  let anchor = selectedLine;
  while (entries[anchor + 1]?.continuation ?? false) anchor += 1;
  if (selectedEntry !== undefined) {
    while (entries[anchor + 1]?.follows === selectedEntry.id) anchor += 1;
  }
  if (selectedEntry?.follows !== undefined) {
    const owner = entries.findIndex((entry) => entry.id === selectedEntry.follows);
    // A distant owner must never push the selected child out of the window.
    if (owner !== -1 && anchor - owner + 1 <= maxLines) first = Math.min(first, owner);
  }
  const start = Math.max(
    0,
    Math.min(entries.length - maxLines, Math.min(first, anchor - maxLines + 1)),
  );
  return entries.slice(start, start + maxLines);
};

/**
 * A generic selectable list: identity-held selection, arrow and router-decoded
 * movement, section headers, an optional footer, the house selection style,
 * a bounded window that scrolls with the cursor, and a render cache keyed by
 * width plus content. It imports no domain type and knows nothing about runs,
 * lanes or gates.
 */
export const makeRowList = (options: RowListOptions): RowList => {
  const { theme } = options;
  let selected: string | undefined;
  let lastIds: readonly string[] = [];
  let cachedSignature: string | undefined;
  let cachedWindow: readonly Entry[] = [];

  const notify = (id: string | undefined): void => {
    options.onSelectionChange?.(id);
  };

  /** Hold selection by id; a replaced row set falls back to the nearest index. */
  const syncSelection = (rows: readonly SelectableRow[]): void => {
    const ids = rows.map((row) => row.id);
    if (ids.length === 0) {
      lastIds = [];
      if (selected !== undefined) {
        selected = undefined;
        notify(undefined);
      }
      return;
    }
    if (selected !== undefined && ids.includes(selected)) {
      lastIds = ids;
      return;
    }
    const previousIndex = selected === undefined ? 0 : Math.max(0, lastIds.indexOf(selected));
    const next = ids[Math.min(previousIndex, ids.length - 1)] as string;
    lastIds = ids;
    if (next !== selected) {
      selected = next;
      notify(next);
    }
  };

  const move = (delta: 1 | -1): void => {
    const rows = options.rows();
    syncSelection(rows);
    const ids = rows.map((row) => row.id);
    if (ids.length === 0) return;
    const index = selected === undefined ? 0 : ids.indexOf(selected);
    const next = ids[Math.max(0, Math.min(ids.length - 1, index + delta))] as string;
    if (next !== selected) {
      selected = next;
      notify(next);
      options.requestRender?.();
    }
  };

  const styleEntry = (entry: Entry, width: number): string => {
    if (entry.header) {
      return theme.style(truncateToWidth(entry.text, width), { fg: "muted", bold: true });
    }
    if (entry.continuation) {
      const gutter = "  ".repeat(entry.indent + 1);
      const prefix = entry.last ? `${gutter}└ ` : entry.first ? `${gutter}├ ` : `${gutter}│ `;
      return theme.fg("dim", truncateToWidth(`${prefix}${entry.text}`, width));
    }
    if (!entry.selected) {
      return truncateToWidth(`${"  ".repeat(entry.indent + 1)}${entry.text}`, width);
    }
    const plain = truncateToWidth(
      `${SELECTION_MARKER}${"  ".repeat(entry.indent)}${entry.text}`,
      width,
    );
    const marked = plain.startsWith(SELECTION_MARKER)
      ? `${theme.fg("accent", SELECTION_MARKER)}${plain.slice(SELECTION_MARKER.length)}`
      : plain;
    return theme.style(marked, { bg: "selectedBg" });
  };

  const render = (width: number): string[] => {
    const rows = options.rows();
    syncSelection(rows);
    if (rows.length === 0) return [];

    const footer = options.footer?.();
    const signature = [
      String(width),
      selected ?? "",
      footer ?? "",
      String(options.maxLines ?? ""),
      ...rows.map(
        (row) =>
          `${row.id}\u0001${String(row.indent ?? 0)}\u0001${row.follows ?? ""}\u0001${row.header ?? ""}\u0001${row.lines.join("\u0000")}`,
      ),
    ].join("\u0002");
    if (signature !== cachedSignature) {
      cachedWindow = windowOf(buildEntries(rows, selected), options.maxLines);
      cachedSignature = signature;
    }

    const lines = cachedWindow.map((entry) => styleEntry(entry, width));
    if (footer !== undefined) lines.push(theme.fg("dim", truncateToWidth(footer, width)));
    return lines;
  };

  const handleInput = (data: string): void => {
    const rows = options.rows();
    if (rows.length === 0) return;
    syncSelection(rows);
    if (matchesKey(data, Key.up)) {
      move(-1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      move(1);
      return;
    }
    const intent = options.router?.decodeNavigation(data);
    if (intent?.kind === "move" && intent.dir === "up") {
      move(-1);
      return;
    }
    if (intent?.kind === "move" && intent.dir === "down") {
      move(1);
      return;
    }
    if (matchesKey(data, Key.enter) && selected !== undefined) {
      options.onActivate?.(selected);
      options.requestRender?.();
    }
  };

  const invalidate = (): void => {
    cachedSignature = undefined;
    cachedWindow = [];
  };

  const component = defineComponent({ render, invalidate, handleInput });

  return {
    render,
    invalidate,
    handleInput,
    selectedId: () => {
      syncSelection(options.rows());
      return selected;
    },
    select: (id: string) => {
      if (id === selected) return;
      if (!options.rows().some((row) => row.id === id)) return;
      selected = id;
      notify(id);
      options.requestRender?.();
    },
    component,
  };
};
